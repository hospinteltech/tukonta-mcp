import { checkUploadFile, expensePdfUploads } from "./expense-pdf-upload.js";
import { quotedRecordText } from "../write/document-language.js";
import { t, formatDocumentNumber } from "../i18n/index.js";
import { type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, type PendingOperation } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { documentFields } from "../tukonta/read/documents.js";
import { TukontaClient, TukontaError } from "../tukonta/client.js";
import { attachedPdfSchema, expenseAttachment } from "../write/expense.js";
import { ExpensePdfError, readExpensePdf } from "../write/expense-pdf.js";
import { expenseTarget, missingExpense, readExpenseDraft, selectExpense } from "../write/expense-update.js";
import { hash, invoiceRecordId } from "../write/invoice-update.js";
import { euros } from "../write/money.js";
import { readOnlyAnnotations, type CompanyCall } from "./context.js";
import { confirmationError, confirmedBy } from "./write-confirmation.js";

const inputSchema = expenseTarget.extend({
  pdfPath: z.string().min(1).optional().describe("Full path to a PDF in your home or temporary folder"),
  attachPdf: z.literal(true).optional().describe("Request an upload link"),
  uploadFor: z.uuid().optional().describe("Code after upload"),
});
const expenseSchema = z.object({
  ...documentFields, id: invoiceRecordId, issued: z.boolean(), expense_number: z.string().nullish(),
  provider: z.object({ id: invoiceRecordId, business_name: z.string().nullish(), trade_name: z.string().nullish() }),
});
const targetChanged = () => t("attachExpensePdf.expenseChangedPrepareNewPdf");
const replacement = () => t("attachExpensePdf.existingPdfWillBeReplaced");
async function currentExpense(client: TukontaClient, id: string, request: CompanyCall["request"]) {
  const value = await readExpenseDraft(client, id, request).catch((error: unknown) => {
    if (!(error instanceof TukontaError && error.status === 404)) throw error;
    return null;
  });
  if (value === null) return null;
  const result = expenseSchema.safeParse(value);
  return result.success && result.data.id === id ? result.data : undefined;
}

export function attachmentTarget(id: string) {
  return {
  tool: "attach_expense_pdf", key: businessKey("attach_expense_pdf", id), targetId: id,
  async reconcile(call: WriteCall, entry: PendingOperation): Promise<Reconciliation> {
    const found = await currentExpense(call.client, id, call.request).catch(() => undefined);
    if (found === null) return { state: "not_found" };
    const direction = found ? t("attachExpensePdf.expenseFoundCheckAttachmentTukonta") : t("attachExpensePdf.checkExpenseAndAttachmentTukonta");
    return { state: "unknown", reply: call.result(t("attachExpensePdf.pdfUploadResultUnknown", { direction }),
      { status: "unknown", operationId: entry.operationId, id }, true) };
  },
} as const;
}

export function registerAttachExpensePdf(
  server: StaticToolServer, pipeline: OperationPipeline,
) {
  const uploads = expensePdfUploads<{ expenseId: string; documentFingerprint: string }>();
  server.addTool("prepare_attach_expense_pdf", {
    title: "Prepare an expense PDF attachment",
    description: "Add or replace a PDF on an existing expense. For a link: attachPdf → uploadFor.",
    annotations: readOnlyAnnotations,
    inputSchema,
  }, ({ profile: name, uploadFor, ...fields }, extra) => pipeline.prepare(name, extra, async (call) => {
    const { profile, request, result, client } = call;
    const reject = (message: string) => result(message, { status: "rejected" }, true);
    client.checkWriteData(fields);
    const upload = uploadFor ? uploads.get(uploadFor, call) : undefined;
    if (uploadFor) {
      if (!upload || Object.keys(fields).length) return reject(t("attachExpensePdf.requestNewPdfUploadLink"));
      if (!upload.pdf) return reject(t("attachExpensePdf.pdfHasNotBeenUploaded"));
    } else if (Boolean(fields.pdfPath) === Boolean(fields.attachPdf)) {
      return reject(t("attachExpensePdf.provideFullPathPdfOr"));
    }
    let pdf = upload?.pdf;
    if (fields.pdfPath) {
      try {
        pdf = await readExpensePdf(fields.pdfPath);
      } catch (error) {
        if (!(error instanceof ExpensePdfError)) throw error;
        return reject(error.message);
      }
    }
    if (pdf) checkUploadFile(call, pdf);
    const selection = upload ? { id: upload.details.expenseId } : await selectExpense(fields, client, request);
    if (selection.candidates) {
      const choices = selection.candidates.map(({ id, date, total }) => `• ${date} — ${euros.format(total)} (ID ${quotedRecordText(id)}).`).join("\n");
      return result(t("attachExpensePdf.severalExpensesMatchChooseCorrect", { choices }), { status: "choose_expense", candidates: selection.candidates });
    }
    const { id } = selection;
    if (!id) return reject(selection.error ?? missingExpense());
    const pending = attachmentTarget(id);
    pipeline.invalidate(call, pending);
    const stale = pipeline.staleEdit(call);
    if (stale) return stale;
    uploads.invalidate((details, code) => details.expenseId === id && code !== uploadFor && !!uploads.get(code, call));
    const previous = await pipeline.checkPending(call, pending);
    if (previous) return previous;
    const expense = await currentExpense(client, id, request);
    if (!expense) return reject(missingExpense());
    if (selection.matches && !selection.matches(expense)) return reject(targetChanged());
    const refusal = confirmationError(call.confirmation, profile, call.context, profile.env === "production" && expense.issued);
    if (refusal) return refusal;
    const documentFingerprint = hash(JSON.stringify(expense));
    if (upload && upload.details.documentFingerprint !== documentFingerprint) return reject(targetChanged());
    const number = expense.expense_number?.trim();
    const label = number ? formatDocumentNumber(quotedRecordText(number)) : t("attachExpensePdf.noNumber");
    const action = t("attachExpensePdf.attachPdfExpense", { label });
    const card = [
      `${expense.issued ? t("attachExpensePdf.confirmedExpense") : t("attachExpensePdf.expenseDraft")} ${label} · ${expense.date} · ${euros.format(expense.total_amount)}`,
      ...(expense.provider.business_name || expense.provider.trade_name
        ? [quotedRecordText(expense.provider.business_name || expense.provider.trade_name || "")] : []),
      pdf ? `PDF — ${quotedRecordText(pdf.info.name)}.` : undefined,
      replacement(),
    ].filter(Boolean).join("\n");
    const operation = { ...pending,
      document: t("attachExpensePdf.attachmentExpense", { label }) } as const;
    return pipeline.journal.locked(request, async (changes) => {
      const previous = await pipeline.checkPending(call, operation, changes);
      if (previous) return previous;
      if (!pdf) {
        try {
          const page = await uploads.open(call, { expenseId: id, documentFingerprint });
          const stale = pipeline.staleEdit(call);
          if (stale) {
            uploads.close(page.uploadFor);
            return stale;
          }
          return result(t("attachExpensePdf.openUploadPageTellMe", { card, url: page.uploadUrl }),
            { status: "upload_required", id, ...page });
        } catch {
          return reject(t("attachExpensePdf.couldNotOpenPdfUpload"));
        }
      }
      if (uploadFor) {
        const stale = pipeline.staleEdit(call);
        if (stale) return stale;
        if (!uploads.get(uploadFor, call)) return reject(t("attachExpensePdf.requestNewPdfUploadLink"));
        uploads.close(uploadFor);
      }
      const file = pdf;
      return pipeline.preview(call, {
        ...operation, payload: pdf.info, card, action, formRequired: profile.env === "production" && expense.issued, title: t("attachExpensePdf.attachPdf"),
        formPrompt: t("attachExpensePdf.confirmPdfUploadDialog"), cancelled: t("attachExpensePdf.uploadCanceledRequestNewPreview"),
        resultFields: { id },
        async run(fresh, { send, operationId }) {
          const { client, request, result } = fresh;
          const reject = (message: string) => result(message, { status: "rejected", id }, true);
          const current = await currentExpense(client, id, request);
          if (!current || hash(JSON.stringify(current)) !== documentFingerprint) return reject(targetChanged());
          const refusal = t("attachExpensePdf.tukontaRejectedPdfCheckExpense");
          return send(() => client.postPdf(`/expenses/${encodeURIComponent(id)}/attachment`,
            file.info.name, file.bytes, request, attachedPdfSchema), {
            rejections: { 401: refusal, 429: refusal, other: refusal },
            result(value) {
              const attachment = expenseAttachment(value);
              const summary = t("attachExpensePdf.pdfAttachedExpense", { fresh: confirmedBy(fresh) });
              return result(`${summary} ${quotedRecordText(attachment.fileName)} (${quotedRecordText(attachment.fileSize)}).`,
                { status: "attached", pdfStatus: "attached", operationId, id, ...attachment });
            },
          });
        },
      });
    });
  }, "attach_expense_pdf", fields));
}
