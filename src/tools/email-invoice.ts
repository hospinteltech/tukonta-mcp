import { quotedRecordText } from "../write/document-language.js";
import { t, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { type OperationPipeline, type WriteCall } from "../write/operation.js";
import { businessKey, type PendingChanges } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { comparableEmail } from "../tukonta/email-address.js";
import { euros } from "../write/invoice-draft.js";
import {
  draftPdfPending, emailInputChanged, emailInvoiceInput, emailPending, emailResponse, emailUnknown, inspectInvoiceForEmail,
  selectInvoiceForEmail,
} from "../write/invoice-email.js";
import { hash } from "../write/invoice-update.js";
import { readOnlyAnnotations } from "./context.js";
import { confirmedBy, openConfirmationApp } from "./write-confirmation.js";

function previousSuccess(event: { time: string; recipientHash: string }, recipientHash: string, address: string,
  env: WriteCall["profile"]["env"],
) {
  const date = formatDate(event.time, { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Madrid" });
  if (env === "sandbox") return t("emailInvoice.thisInvoiceWasAlreadySent", { date });
  return event.recipientHash === recipientHash
    ? t("emailInvoice.alreadySentToAddress", { date, address: quotedRecordText(address) })
    : t("emailInvoice.alreadySentWithoutAddress", { date });
}

const rejections = {
  get 400() { return t("emailInvoice.emailNotSentCheckRecipient"); },
  get 401() { return t("emailInvoice.emailNotSentCreateRead"); },
  get 404() { return t("emailInvoice.emailNotSentInvoiceNot"); },
  get 409() { return t("emailInvoice.emailNotSent", { emailPending: emailPending() }); },
  get 429() { return t("emailInvoice.emailNotSentTukontaS"); },
  get other() { return t("emailInvoice.emailNotSentTukontaRejected"); },
};

export function registerEmailInvoice(
  server: StaticToolServer, pipeline: OperationPipeline,
): void {
  server.addTool("prepare_email_invoice", {
    title: "Prepare an invoice email",
    description: "Email a PDF copy of an issued invoice or an invoice draft.",
    annotations: readOnlyAnnotations,
    inputSchema: emailInvoiceInput,
  }, (input, extra) => pipeline.prepare(input.profile, extra, async (call) => {
    const { profile, request, company, result, client } = call;
    client.checkWriteData(input);
    const reject = (message: string) => result(message, { status: "rejected" }, true);
    const selection = await selectInvoiceForEmail(input, client, request);
    if (selection.candidates) {
      const choices = selection.candidates.map(({ id, date, total, description }) =>
        `• ${date} · ${euros.format(total)}${description ? ` · ${quotedRecordText(description)}` : ""} (ID ${quotedRecordText(id)})`).join("\n");
      return result(t("emailInvoice.severalInvoicesMatchChooseCorrect", { choices }), {
        status: "choose_document", candidates: selection.candidates,
      });
    }
    const { id: invoiceId, invoiceMatches } = selection;
    if (!invoiceId) return reject(selection.error ?? emailInputChanged());
    const env = profile.env;
    const companyId = String(company.id);
    const target = { tool: "email_invoice", key: businessKey("email_invoice", invoiceId), targetId: invoiceId } as const;
    const previousPending = (changes: PendingChanges) => changes.entries.find((row) =>
      row.businessKey === target.key && row.env === env && row.companyId === companyId);
    const acknowledgement = (call: WriteCall, operationId: string) =>
      call.result(emailUnknown(), { status: "unknown", id: invoiceId, operationId }, true);
    const receipt = (changes: PendingChanges) => changes.receipt(env, companyId, invoiceId);
    const fields = {
      to: input.to, subject: input.subject, body: input.body, subjectTranslation: input.subjectTranslation,
      bodyTranslation: input.bodyTranslation, keepOriginalText: input.keepOriginalText,
    };
    const { snapshot, error: snapshotError } = await inspectInvoiceForEmail(client, invoiceId, profile, fields, request, invoiceMatches);
    if (!snapshot) return reject(snapshotError);

    const { to } = snapshot.envelope;
    client.checkWriteData(snapshot.envelope);
    const recipientHash = hash(comparableEmail(to));
    const action = t("emailInvoice.send", { to });
    return pipeline.journal.locked(request, async (changes) => {
      const previous = previousPending(changes);
      const lastSuccess = receipt(changes);
      let warning: string | undefined;
      if (previous) {
        if (previous.state === "sent") changes.save({ ...previous, state: "unknown" });
        if (!input.allowResend || !input.confirmPreviousUnknown) return acknowledgement(call, previous.operationId);
        if (call.confirmation !== "elicitation") return reject(`${emailUnknown()} ${openConfirmationApp()}`);
        warning = t("emailInvoice.previousSendResultUnknownYou");
      } else if (lastSuccess) {
        warning = previousSuccess(lastSuccess, recipientHash, to, env);
        if (!input.allowResend) return reject(t("emailInvoice.confirmExplicitlyIfYouWant", { warning }));
      }
      const card = warning ? `${warning}\n${snapshot.card}` : snapshot.card;
      const fingerprint = hash(JSON.stringify([snapshot.fingerprint, company.business_name, company.cif]));
      const { draft, number } = snapshot;
      const document = number ? t("emailInvoice.invoice", { number: formatDocumentNumber(quotedRecordText(number)) }) : t("documents.invoiceDraft");
      const invoiceFields = { id: invoiceId, ...(number !== undefined && { number }) };
      return pipeline.preview(call, {
        ...target, card, action, title: draft ? t("emailInvoice.sendThisInvoiceDraft") : t("emailInvoice.sendThisInvoice"), payload: snapshot.envelope, productionBanner: true,
        formRequired: !!previous, reviewedPending: previous?.operationId,
        cancelled: t("emailInvoice.sendingCanceledRequestNewPreview"),
        resultFields: invoiceFields,
        async run(fresh, { send, changes, operationId }) {
          const { client, request, result, company } = fresh;
          if (previousPending(changes)?.operationId !== previous?.operationId) {
            return result(emailUnknown(), { status: "unknown", id: invoiceId }, true);
          }
          if (receipt(changes)?.time !== lastSuccess?.time) {
            return result(t("emailInvoice.alreadySentRefreshPreview"), { status: "rejected", id: invoiceId }, true);
          }
          const check = await inspectInvoiceForEmail(client, invoiceId, profile, fields, request);
          if (!check.snapshot || hash(JSON.stringify([check.snapshot.fingerprint, company.business_name, company.cif])) !== fingerprint) {
            return result(check.error === draftPdfPending() ? draftPdfPending() : emailInputChanged(), { status: "rejected", id: invoiceId }, true);
          }
          const envelope = check.snapshot.envelope;
          const fieldsResult = { ...invoiceFields, operationId };
          return send(() => {
            if (previous) changes.remove(previous);
            return client.postJson(`/invoices/${encodeURIComponent(invoiceId)}/email`, envelope, request, emailResponse);
          }, {
            rejections,
            refusal: (message, reason, error) => {
              const pdfPending = draft && error.status === 400 && (!reason || /\bpdf\b/iu.test(reason));
              return result(`${pdfPending ? draftPdfPending() : message} ${confirmedBy(fresh)}`, { ...fieldsResult, status: "rejected" }, true);
            },
            unknown: () => result(`${emailUnknown()} ${confirmedBy(fresh)}`, { ...fieldsResult, status: "unknown" }, true),
            result({ to: sentTo, message: tukontaMessage }) {
              const sentRecipientHash = hash(comparableEmail(sentTo));
              changes.saveReceipt(env, companyId, invoiceId, {
                time: new Date(Math.max(Date.now(), lastSuccess ? Date.parse(lastSuccess.time) + 1 : 0)).toISOString(),
                recipientHash: sentRecipientHash,
              });
              const recipients = { sentTo: quotedRecordText(sentTo), to: quotedRecordText(to) };
              let message = t("emailInvoice.sent", { document, ...recipients });
              if (sentRecipientHash !== recipientHash) {
                message = env === "sandbox"
                  ? t("emailInvoice.tukontaSandboxSentEmailYour", recipients)
                  : t("emailInvoice.tukontaReportsThatSentEmail", recipients);
              }
              return result(`${message} ${confirmedBy(fresh)}`, { ...fieldsResult, status: "emailed", sentTo, tukontaMessage });
            },
          });
        },
      });
    });
  }, "email_invoice", input));
}
