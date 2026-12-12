import { checkUploadFile, expensePdfUploads } from "./expense-pdf-upload.js";
import { t, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, createdCandidate, creationSnapshot, type PendingOperation } from "../write/pending.js";
import { createHash } from "node:crypto";
import type { ToolCallback } from "@modelcontextprotocol/server";
import { z } from "zod";
import { normalizeNif } from "../tukonta/read/parties.js";
import {
  attachedPdfSchema, expenseAttachment, checkExpenseDraft, createdExpenseSchema, expenseBody, expenseCard, expenseInput,
  expenseMatchesFingerprint, expensePaymentPlan, expenseSurchargeHint, expenseTotals, expenseWriteFingerprints,
  findExpenseMatches, hasSurchargeActivity, resolveProvider, type ExpenseInput, type ExpenseDocument,
} from "../write/expense.js";
import { expenseActivityIssue } from "../write/expense-activity.js";
import { expenseDocumentDateNote, quotedRecordText } from "../write/document-language.js";
import { ExpensePdfError, readExpensePdf, type ExpensePdf, type PdfInfo } from "../write/expense-pdf.js";
import { duaBody, duaValidation, expenseArticle, expenseRejection, missingDua } from "../write/customs-vat.js";
import { retentionHint } from "../write/money.js";
import { attachmentTarget } from "./attach-expense-pdf.js";
import { type CompanyContext } from "./context.js";
import { confirmationError, confirmedBy, writeResult } from "./write-confirmation.js";

type DateChoice = { key: string; move: boolean; expenseFields: string };
type Prepared = {
  body: ReturnType<typeof expenseBody>;
  sourceDate: string;
  requestedEpigraph?: string;
  dateChoice: DateChoice;
  selection: Pick<ExpenseInput, "providerId" | "providerNif">;
  supplier: { name: string; nif?: string; country?: string };
  matchesFingerprint: string;
  surchargeWarning: boolean;
  documentTotal: number;
  allowDuplicate: boolean;
  pdfInfo?: PdfInfo;
  pdfPath?: string;
  uploaded?: ExpensePdf;
  card: string;
};
type PdfStatus = "attached" | "rejected" | "unknown" | "none";
const noCompleteList = () => t("createExpense.couldNotCheckAllExpenses");
const oldUpload = () => t("createExpense.linkExpiredOrPreviewWas");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const fingerprint = ({ body, sourceDate, dateChoice, documentTotal, allowDuplicate, pdfInfo, matchesFingerprint, surchargeWarning }: Prepared) =>
  hash(JSON.stringify({ body, sourceDate, moveToActivityStart: dateChoice.move, documentTotal, allowDuplicate,
    pdfInfo, matchesFingerprint, surchargeWarning }));

type ExpenseOutcome = {
  document: ExpenseDocument; operationId: string; confirmation: WriteCall["confirmation"];
  resultId?: string; reconciledByRead?: boolean; missingShares?: boolean;
};

function knownCreation(
  event: ExpenseOutcome, context: CompanyContext, status: PdfStatus, attachment?: ReturnType<typeof expenseAttachment>, journalIssue = false,
) {
  const label = event.document.issued ? t("attachExpensePdf.confirmedExpense") : t("attachExpensePdf.expenseDraft");
  const draft = event.reconciledByRead ? t("createExpense.foundTukontaVerifiedReadingBack", { label }) : t("createExpense.createdTukonta", { label });
  const pdf = attachment ? `${t("createExpense.pdfAttached")} ${quotedRecordText(attachment.fileName)} (${quotedRecordText(attachment.fileSize)}).`
    : status === "unknown" ? " " + t("attachExpensePdf.pdfUploadResultUnknown", {
      direction: t("attachExpensePdf.checkExpenseAndAttachmentTukonta"),
    }) : status === "none" ? "" : t("createExpense.automaticPdfAttachmentCouldNot");
  const journal = journalIssue ? t("createExpense.journalReportedErrorCheckDraft") : "";
  const missingShares = event.missingShares ? "\n" + t("expenseUpdate.sharesUnavailableAfterRecovery") : "";
  return writeResult(`${draft}${pdf} ${confirmedBy(event)}${journal}${missingShares}`, context, {
    status: "created", id: event.resultId, operationId: event.operationId, confirmation: event.confirmation,
    issued: event.document.issued ?? false, pdfStatus: status, ...attachment, reconciledByRead: event.reconciledByRead ?? false,
  });
}

export const createExpenseInput = z.strictObject({
  profile: z.string().min(1),
  uploadFor: z.uuid().optional().describe("Code after upload"),
  ...expenseInput.partial().shape,
}, { error: () => t("createExpense.checkExpenseFieldsAndRemove") }).superRefine(({ confirm, lines }, ctx) => {
  if (confirm && lines?.some(({ customsVat }) => customsVat && (!customsVat.duaNumber || !customsVat.admissionDate))) {
    ctx.addIssue({ code: "custom", path: ["lines"], message: missingDua() });
  }
});

export function createExpensePreparation(pipeline: OperationPipeline) {
  const uploads = expensePdfUploads<{ input: z.output<typeof expenseInput>; dateChoice: DateChoice }>();

  function invalidatePreviousChoice(call: WriteCall, choice: DateChoice) {
    const changed = (previous: DateChoice) => previous.key === choice.key &&
      (previous.move !== choice.move || previous.expenseFields !== choice.expenseFields);
    pipeline.invalidate(call, (preview) => preview.replacement?.key === choice.key &&
      preview.replacement.value !== JSON.stringify([choice.move, choice.expenseFields]));
    uploads.invalidate(({ dateChoice }) => changed(dateChoice));
  }

  return ({ profile: profileName, uploadFor, ...fields }: z.output<typeof createExpenseInput>, extra: Parameters<ToolCallback<typeof createExpenseInput>>[1]) =>
    pipeline.prepare(profileName, extra, async (baseCall) => {
      const { profile, request, company, result, client } = baseCall;
      client.checkWriteData(fields);
      const upload = uploadFor ? uploads.get(uploadFor, baseCall) : undefined;
      if (uploadFor) {
        if (!upload) return result(oldUpload(), {}, true);
        if (Object.keys(fields).length) return result(t("createExpense.requestNewPreviewChangeExpense"), {}, true);
        if (!upload.pdf) return result(t("attachExpensePdf.pdfHasNotBeenUploaded"), {}, true);
      }
      const parsed = expenseInput.safeParse(upload?.details.input ?? fields);
      if (!parsed.success) return result(t("createExpense.enterDocumentNumberAndDate"), {}, true);
      const source = parsed.data;
      const move = source.moveToActivityStart === true;
      const dateChoice = {
        key: hash(JSON.stringify([profile.name, profile.env, String(company.id), source.providerId,
          normalizeNif(source.providerNif ?? ""), source.expenseNumber, source.date])),
        move,
        expenseFields: hash(JSON.stringify(source)),
      };
      invalidatePreviousChoice(baseCall, dateChoice);
      const formRequired = profile.env === "production" &&
        (source.paid === true || source.payments?.some(({ paid }) => paid) === true);
      const refusal = confirmationError(baseCall.confirmation, profile, baseCall.context, formRequired);
      if (refusal) return refusal;
      const { error, issue: activity, epigraph, effectiveEpigraph } = expenseActivityIssue(company.activities, source.date, source.epigraph);
      if (error) return result(error, { status: "rejected" }, true);
      if (activity && (activity.status === "after_activity" || !move)) {
        const { message, question, ...details } = activity;
        return result(`${message} ${question}`, details);
      }
      const shiftedDate = activity?.status === "before_activity" ? activity.activityStartDate : undefined;
      const dateText = shiftedDate
        ? t("createExpense.dateTukontaDocument", { shiftedDate: formatDate(shiftedDate), date: formatDate(source.date) })
        : move ? t("createExpense.originalDocumentDateWasKept") : undefined;
      const resolvedLines = [];
      for (const [index, line] of source.lines.entries()) {
        if (line.customsVat) {
          const invalid = duaValidation({
            ...duaBody(line.customsVat), vat_rate: line.vatRate,
            retention_rate: line.retentionRate, surcharge_rate: line.surchargeRate,
          }, source.confirm === true);
          if (invalid) return result(t("createExpense.line", { value: index + 1, invalid }), { status: "rejected" }, true);
        }
        const article = expenseArticle(line.expenseType, !!line.customsVat);
        if ("error" in article) return result(t("createExpense.lineCategoryError", {
          value: index + 1,
          error: article.error,
        }), { status: "rejected" }, true);
        resolvedLines.push({ ...line, expenseType: article.code });
      }
      const documentDateNote = shiftedDate && expenseDocumentDateNote(profile.documentLanguage, source.date);
      const input = {
        ...source, epigraph, lines: resolvedLines,
        ...(shiftedDate && {
          date: shiftedDate,
          note: [source.note, documentDateNote].filter(Boolean).join(" "),
        }),
      };
      client.checkWriteData(input);
      const totals = expenseTotals(input);
      if (!totals) return result(t("createExpense.expenseAmountTooLargeCalculate"), {}, true);
      const supplier = await resolveProvider(input, client, request);
      if (!supplier.provider) return result(supplier.error, {}, true);
      const provider = supplier.provider;
      const { baseCents, vatCents, retentionCents, surchargeCents, totalCents, differenceCents, lines } = totals;
      const payment = expensePaymentPlan(input, totalCents, source.date);
      const body = expenseBody(input, provider.id, payment.transactions);
      const cardInput = { ...input, epigraph: effectiveEpigraph };
      const surchargeWarning = input.lines.some((line) => line.surchargeRate > 0) && !hasSurchargeActivity(company.activities);
      const document: ExpenseDocument = {
        providerId: provider.id, providerNif: normalizeNif(provider.nif ?? "") || undefined,
        number: input.expenseNumber, date: input.date, totalCents, ...expenseWriteFingerprints(body, effectiveEpigraph), ...(body.issued && { issued: true }),
      };
      let file = upload?.pdf;
      try {
        if (input.pdfPath) file = await readExpensePdf(input.pdfPath);
      } catch (error) {
        if (!(error instanceof ExpensePdfError)) throw error;
        return result(error.message, {}, true);
      }
      if (file) checkUploadFile(baseCall, file);
      if (!Number.isSafeInteger(differenceCents) || Math.abs(differenceCents) > 1) {
        const card = expenseCard(cardInput, provider, totals, profile.documentLanguage, undefined, file?.info, dateText, undefined, surchargeWarning);
        const hint = expenseSurchargeHint(input, totals) || retentionHint({
          ...totals, lines: totals.lines.filter((_, index) => !input.lines[index].customsVat),
        });
        return result(t("createExpense.lineTotalDiffersDocumentTotal", { card, hint }),
          { status: "rejected", baseCents, vatCents, retentionCents, surchargeCents, totalCents, lines,
            ...(Number.isSafeInteger(differenceCents) && { differenceCents }) }, true);
      }
      if (payment.error) return result(payment.error, { status: "rejected" }, true);
      // Recovery compares the effective activity, API body and PDF identity. A path or
      // upload token can name different bytes, so hashing only tool arguments is insufficient.
      const call = { ...baseCall, requestHash: businessKey("expense-request", body, file?.info, effectiveEpigraph) };
      const recover = async (next: WriteCall, entry: PendingOperation): Promise<Reconciliation> => {
        if (!entry.before || !entry.expected || entry.evidence?.contentVersion !== businessKey("expense-line-content") ||
          typeof entry.evidence.note !== "string" || typeof entry.evidence.effectiveEpigraph !== "string") {
          return { state: "unknown" };
        }
        const observed: ExpenseDocument = {
          ...document, noteFingerprint: entry.evidence.note, epigraphFingerprint: entry.evidence.effectiveEpigraph,
          linesFingerprint: entry.expected, paymentsFingerprint: typeof entry.evidence?.schedule === "string" ? entry.evidence.schedule : undefined,
          imputationFingerprints: Array.isArray(entry.evidence?.shares) ? entry.evidence.shares : undefined,
          foreignPurchase: entry.evidence?.foreign ? entry.evidence.foreign === businessKey("foreign", true) : undefined,
          issued: entry.evidence?.mode === businessKey("issued", true) ? true : undefined,
        };
        const found = await findExpenseMatches(next.client, observed, next.request);
        if (!found) return { state: "unknown" };
        const candidate = createdCandidate(entry, found, (id) => id);
        if (candidate.state !== "done") return { state: candidate.state };
        const verified = await checkExpenseDraft(next.client, candidate.item, observed, next.request, next.company.activities);
        if (!verified) return { state: "unknown" };
        const event = { operationId: entry.operationId, confirmation: next.confirmation, document: observed,
          resultId: candidate.item, reconciledByRead: true, missingShares: verified.missingShares };
        return { state: "done", reply: knownCreation(event, next.context,
          entry.evidence?.attachment ? "rejected" : "none") };
      };
      const target = { tool: "create_expense", document: t("createExpense.expense", { number: formatDocumentNumber(quotedRecordText(document.number)) }),
        key: businessKey("create_expense", document.providerId, document.number, document.date, document.totalCents), reconcile: recover } as const;
      return pipeline.journal.locked(request, async (changes) => {
        invalidatePreviousChoice(baseCall, dateChoice);
        const pending = await pipeline.checkPending(call, target, changes);
        if (pending) return pending;
        const matches = await findExpenseMatches(client, document, request);
        if (!matches) return result(noCompleteList(), {}, true);
        const card = expenseCard(cardInput, provider, totals, profile.documentLanguage, matches, file?.info, dateText, payment.transactions, surchargeWarning);
        const details = {
          matches, baseCents, vatCents, retentionCents, surchargeCents, totalCents, differenceCents, lines, payments: payment.schedule,
          ...(file && { pdf: { name: file.info.name, size: file.info.size } }),
        };
        if (matches.length && !input.allowDuplicate) {
          return result(t("createExpense.thisExpenseAlreadyExistsTukonta", { card }),
            { status: "duplicate", ...details });
        }
        if (uploadFor && !uploads.get(uploadFor, call)) return result(oldUpload(), {}, true);
        if (input.attachPdf && !file) {
          try {
            const page = await uploads.open(call, { input: source, dateChoice });
            return result(t("attachExpensePdf.openUploadPageTellMe", { card, url: page.uploadUrl }),
              { status: "upload_required", ...page, ...details });
          } catch {
            return result(t("createExpense.couldNotOpenPdfUpload"), {}, true);
          }
        }
        const matchesFingerprint = await expenseMatchesFingerprint(client, matches, request);
        if (!matchesFingerprint) return result(noCompleteList(), {}, true);
        const warning = matches.length ? t("createExpense.youAreAuthorizingAnotherExpense") : "";
        const prepared: Prepared = {
          body, sourceDate: source.date, requestedEpigraph: source.epigraph, dateChoice, matchesFingerprint, surchargeWarning,
          documentTotal: input.total, allowDuplicate: input.allowDuplicate ?? false,
          selection: { providerId: input.providerId, providerNif: input.providerNif }, supplier: provider,
          card: card + warning, pdfInfo: file?.info, pdfPath: input.pdfPath, uploaded: upload?.pdf,
        };
        if (uploadFor) uploads.close(uploadFor);
        return pipeline.preview(call, {
          ...target, formRequired, payload: fingerprint(prepared), card: prepared.card,
          replacement: { key: dateChoice.key, value: JSON.stringify([dateChoice.move, dateChoice.expenseFields]) },
          title: body.issued ? t("createExpense.createConfirmedExpense") : t("createExpense.createExpenseDraft"),
          action: body.issued ? t("createExpense.createConfirmedExpenseAction") : t("createExpense.create"),
          cancelled: t("createExpense.creationWasNotConfirmedRequest"),
          resultFields: details,
          async run(fresh, { send, operationId, changes }) {
            const { client, request, context, company: latest, result } = fresh;
            const reject = (text: string, fields = {}) => result(`${text} ${confirmedBy(fresh)}`,
              { status: "rejected", ...fields }, true);
            const selected = expenseActivityIssue(latest.activities, prepared.sourceDate, prepared.requestedEpigraph);
            if (selected.error || selected.effectiveEpigraph !== effectiveEpigraph) {
              return reject(t("createInvoiceDraft.activityDetailsChangedRequestNew"));
            }
            const { issue: activity, epigraph } = selected;
            const date = activity?.status === "before_activity" && prepared.dateChoice.move ? activity.activityStartDate : prepared.sourceDate;
            if (date !== prepared.body.date || epigraph !== prepared.body.epigraph ||
              (activity && (activity.status === "after_activity" || !prepared.dateChoice.move))) {
              return reject(t("createExpense.activityPeriodChangedRequestNew"));
            }
            const supplier = await resolveProvider(prepared.selection, client, request);
            if (!supplier.provider || supplier.provider.id !== document.providerId ||
              supplier.provider.name !== prepared.supplier.name || supplier.provider.nif !== prepared.supplier.nif ||
              supplier.provider.country !== prepared.supplier.country) {
              return reject(supplier.error ?? t("createExpense.supplierDetailsChangedRequestNew"));
            }
            const surchargeWarning = prepared.body.expense_lines.some((line) => line.surcharge_rate !== undefined) &&
              !hasSurchargeActivity(latest.activities);
            if (surchargeWarning !== prepared.surchargeWarning) {
              return reject(t("createExpense.companySVatSchemeChanged"));
            }
            const before = await findExpenseMatches(client, document, request);
            if (!before) return reject(noCompleteList());
            if (JSON.stringify(before) !== JSON.stringify(matches) ||
              await expenseMatchesFingerprint(client, before, request) !== prepared.matchesFingerprint) {
              return reject(t("createExpense.matchesChangedRequestNewPreview"), { matches: before });
            }
            let pdf = prepared.uploaded;
            if (prepared.pdfPath) {
              pdf = await readExpensePdf(prepared.pdfPath).catch(() => undefined);
              if (!pdf || fingerprint({ ...prepared, pdfInfo: pdf.info }) !== fingerprint(prepared)) {
                return reject(t("createExpense.pdfChangedOrUnavailableRequest"));
              }
            }
            client.checkWriteData(prepared.body);
            const event = { operationId, confirmation: fresh.confirmation, document };
            let createdId: string | undefined;
            const creation = await send(() => client.postJson("/expenses/", body, request,
              createdExpenseSchema.refine(({ issued }) => issued === body.issued)), {
              evidence: {
                before: creationSnapshot(before), expected: document.linesFingerprint,
                evidence: {
                  contentVersion: businessKey("expense-line-content"), note: document.noteFingerprint,
                  ...(document.epigraphFingerprint && { effectiveEpigraph: document.epigraphFingerprint }),
                  ...(document.paymentsFingerprint && { schedule: document.paymentsFingerprint }),
                  ...(document.imputationFingerprints && { shares: document.imputationFingerprints }),
                  ...(document.foreignPurchase !== undefined && { foreign: businessKey("foreign", document.foreignPurchase) }),
                  ...(document.issued && { mode: businessKey("issued", true) }),
                  ...(pdf && { attachment: businessKey("attachment") }),
                },
              },
              rejections: { other: t("createExpense.tukontaRejectedCreationCheckData") },
              reason: (error) => expenseRejection(error, body),
              result: ({ id }) => {
                createdId = id;
                return knownCreation({ ...event, resultId: id }, context, pdf ? "rejected" : "none");
              },
            });
            if (!pdf || !createdId || changes.entries.some((row) => row.operationId === operationId && row.tool === "create_expense")) return creation;
            const id = createdId;
            const created = { ...event, resultId: id };
            const { info, bytes } = pdf;
            if (request.signal.aborted || Date.now() >= request.deadline) return creation;
            return send(() => client.postPdf(`/expenses/${encodeURIComponent(id)}/attachment`, info.name, bytes, request, attachedPdfSchema), {
              target: attachmentTarget(id),
              result: (attachment) => knownCreation(created, context, "attached", expenseAttachment(attachment)),
              refusal: () => knownCreation(created, context, "rejected"),
              unknown: () => knownCreation(created, context, "unknown"),
            });
          },
        });
      });
    });
}
