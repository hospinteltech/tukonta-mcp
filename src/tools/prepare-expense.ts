import { quotedRecordText } from "../write/document-language.js";
import { t, formatDocumentNumber } from "../i18n/index.js";
import { actionInput, withoutAction } from "./action-input.js";
import { createExpenseInput, createExpensePreparation } from "./create-expense.js";
import { type OperationPipeline, type OperationTarget, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, idsInSnapshot, snapshotIds, type PendingOperation } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { TukontaClient, TukontaError } from "../tukonta/client.js";
import { hasSurchargeActivity, resolveProvider } from "../write/expense.js";
import { expenseActivityIssue } from "../write/expense-activity.js";
import {
  buildExpenseUpdate, expenseConfirmInput, expenseShareCard, expenseStateFingerprint, expenseUpdateInput, expenseWithImputations,
  missingExpense, parseExpenseDraft, protectedExpense, readExpenseDraft, selectExpense, unverifiedExpenseShares,
} from "../write/expense-update.js";
import { changedDocumentActivity } from "../write/invoice-fields.js";
import { hash } from "../write/invoice-update.js";
import { euros } from "../write/money.js";
import { expenseRejection } from "../write/customs-vat.js";
import { readOnlyAnnotations, type CompanyCall } from "./context.js";
import { confirmationError, confirmedBy, saveDraftAction } from "./write-confirmation.js";

const changedDraft = () => t("prepareExpense.draftChangedPrepareEditAgain");
const changedExpense = () => t("prepareExpense.expenseChangedPrepareNewPreview");
const blocked = () => t("prepareExpense.expenseLockedPossiblyBecauseWas");
const noteMode = businessKey("note");
const unconfirmMode = businessKey("unconfirm");

type Expense = NonNullable<ReturnType<typeof parseExpenseDraft>["draft"]>;
type SentLines = Parameters<typeof unverifiedExpenseShares>[0];

function saved(call: WriteCall, entry: PendingOperation, actual: Expense, reconciledByRead = false, partial = false, sent?: SentLines) {
  const { issued } = actual;
  const missingShares = sent ? unverifiedExpenseShares(sent, actual) : Array.isArray(entry.evidence?.shares) &&
    actual.expense_lines.some(({ imputation }, index) =>
      imputation === undefined && entry.evidence?.shares?.[index] !== hash("undefined"))
    ? "\n" + t("expenseUpdate.sharesUnavailableAfterRecovery") : "";
  const unconfirm = entry.evidence?.mode === unconfirmMode;
  const status = partial ? "partial" : entry.tool === "confirm_expense" ? "confirmed" : unconfirm ? "unconfirmed" : "updated";
  const message = partial ? blocked() : status === "confirmed" ? t("prepareExpense.expenseConfirmed") :
    unconfirm ? t("prepareExpense.expenseRevertedDraftAndNo") :
      reconciledByRead && !missingShares ? t("prepareExpense.changesSavedAndVerifiedAgainst") : issued ?
        t("prepareExpense.changesConfirmedExpenseWereSaved") : t("prepareExpense.changesExpenseDraftWereSaved");
  return call.result(message + " " + confirmedBy(call) + missingShares, {
    status, id: entry.targetId, issued, operationId: entry.operationId, reconciledByRead,
  });
}

function outcome(draft: NonNullable<ReturnType<typeof parseExpenseDraft>["draft"]>, entry: PendingOperation, fromPut = false) {
  const { evidence } = entry;
  if (!entry.expected || !Array.isArray(evidence?.lineIds) || !Array.isArray(evidence.shares)) return;
  const lineIds = idsInSnapshot(draft.expense_lines.map(({ id }) => id), evidence.lineIds);
  if (evidence.paymentIds !== undefined && !Array.isArray(evidence.paymentIds)) return;
  const paymentIds = evidence.paymentIds && idsInSnapshot(draft.transactions.map(({ id }) => id), evidence.paymentIds);
  const observed = expenseStateFingerprint(draft, lineIds, paymentIds);
  const foreign = draft.is_purchased_in_foreign_provider_country;
  if (observed === entry.expected && (!evidence.foreign || hash(String(foreign)) === evidence.foreign || fromPut && foreign === undefined) &&
    draft.expense_lines.every(({ imputation }, index) => {
      const expected = evidence.shares?.[index];
      if ((evidence.mode === noteMode || paymentIds) && expected === hash("undefined")) return true;
      return imputation === undefined ? Boolean(evidence.observable) : hash(String(imputation)) === expected;
    })) return "updated";
  if (hash(String(foreign)) === evidence.beforeForeign && Array.isArray(evidence.partial) && evidence.partial.includes(observed)) return "partial";
}

async function reconcile(call: WriteCall, entry: PendingOperation, sent?: SentLines): Promise<Reconciliation> {
  const id = entry.targetId;
  if (!id) return { state: "unknown" };
  const { draft } = parseExpenseDraft(await readExpenseDraft(call.client, id, call.request), id, true);
  if (!draft) return { state: "unknown" };
  const state = outcome(draft, entry);
  if (state === "updated") return { state: "done", reply: saved(call, entry, draft, true, false, sent) };
  if (hash(JSON.stringify(draft)) === entry.before) return { state: "not_found" };
  return { state: "unknown", reply: state === "partial" ? saved(call, entry, draft, true, true, sent) : undefined };
}

function readCurrent(client: TukontaClient, id: string, request: CompanyCall["request"]) {
  return readExpenseDraft(client, id, request).catch((error: unknown) => {
    if (error instanceof TukontaError && error.status === 404) return undefined;
    throw error;
  });
}

const expenseActions = z.discriminatedUnion("action", [
  actionInput(createExpenseInput.safeExtend({ action: z.literal("create") })),
  actionInput(expenseUpdateInput.extend({ action: z.literal("update") })),
  actionInput(expenseConfirmInput.extend({ action: z.enum(["confirm", "unconfirm"]) })),
]);

export function registerExpenseTool(server: StaticToolServer, pipeline: OperationPipeline): void {
  const create = createExpensePreparation(pipeline);
  server.addTool("prepare_expense", {
    title: "Prepare an expense",
    description: "Create, edit, confirm or reopen an expense. For an existing expense, pass expenseId or lookup.",
    annotations: readOnlyAnnotations,
    inputSchema: expenseActions,
  }, (input, extra) => {
    if (input.action === "create") {
      return create(withoutAction(input), extra);
    }
    const confirming = input.action === "confirm";
    const unconfirm = input.action === "unconfirm";
    const perform = confirming ? "confirm_expense" : unconfirm ? "unconfirm_expense" : "update_expense";
    return pipeline.prepare(input.profile, extra, async (call) => {
      const { profile, request, company, result, client } = call;
      const reject = (message: string) => result(message, { status: "rejected" }, true);
      client.checkWriteData(input);
      const selection = await selectExpense(input, client, request);
      if (selection.candidates) {
        const options = selection.candidates.map(({ id, date, total }) => `• ${date} — ${euros.format(total)} (ID ${quotedRecordText(id)}).`).join("\n");
        return result(t("prepareExpense.severalExpensesMatchChooseCorrect", { options }),
          { status: "choose_expense", candidates: selection.candidates });
      }
      const { id } = selection;
      if (!id) return reject(selection.error ?? missingExpense());
      const target: OperationTarget = { tool: perform, key: businessKey("update_expense", id), targetId: id, reconcile: (call, entry) => reconcile(call, entry),
        document: t("prepareExpense.expense", { value: "lookup" in input && input.lookup?.expenseNumber ? formatDocumentNumber(quotedRecordText(input.lookup.expenseNumber)) : `ID ${quotedRecordText(id)}` }) };
      const pending = await pipeline.checkPending(call, target);
      if (pending) return pending;
      const current = await readCurrent(client, id, request);
      if (!current) return reject(missingExpense());
      const noteOnly = "noteOnly" in input && input.noteOnly === true;
      const { draft, error: draftError } = parseExpenseDraft(current, id, true);
      if (!draft) return reject(draftError);
      if (selection.matches && !selection.matches(draft)) return reject(changedExpense());
      const formRequired = perform === "update_expense" && draft.issued;
      const refusal = confirmationError(call.confirmation, call.profile, call.context, call.profile.env === "production" && formRequired);
      if (refusal) return refusal;
      if (confirming && draft.issued) return reject(t("prepareExpense.expenseAlreadyConfirmed"));
      const changes = "changes" in input ? input.changes ?? {} : {};
      const changedFields = Object.keys(changes);
      if (unconfirm && !draft.issued) {
        return reject(t("prepareExpense.revertDraftSelectConfirmedExpense"));
      }
      if (!confirming && !unconfirm && !changedFields.length) return reject(t("prepareExpense.specifyLeastOneChange"));
      if (noteOnly && (changes.note === undefined || changedFields.some((key) => key !== "note"))) {
        return reject(t("prepareExpense.supplyOnlyChangesNoteWhen"));
      }
      const locked = draft.locked || draft.is_locked;
      const lockedSchedule = locked && changedFields.length > 0 &&
        changedFields.every((key) => key === "dueDate" || key === "payments");
      if (locked && !noteOnly && !lockedSchedule) return reject(t("prepareExpense.thisExpenseLockedOnlyNote"));
      const preparedExpense = lockedSchedule ? { expense: draft }
        : expenseWithImputations(draft, input.imputations, confirming || noteOnly || unconfirm);
      if (!preparedExpense.expense) return reject(preparedExpense.error);
      if (changes.epigraph) {
        const activity = changedDocumentActivity(company.activities, changes.date ?? draft.date, changes.epigraph, t("prepareExpense.expenseGenitive"));
        if (activity.error) return reject(activity.error);
      } else if (changes.date) {
        const { error, issue } = expenseActivityIssue(company.activities, changes.date, draft.epigraph ?? undefined);
        const activityError = error ?? issue?.message;
        if (activityError) return reject(activityError);
      }
      let newProvider;
      if (changes.provider) {
        const resolved = await resolveProvider(changes.provider, client, request);
        if (!resolved.provider) return reject(resolved.error);
        newProvider = resolved.provider;
      }
      const update = buildExpenseUpdate(preparedExpense.expense, changes, profile.documentLanguage, hasSurchargeActivity(company.activities), newProvider,
        confirming ? "confirm" : unconfirm ? "unconfirm" : noteOnly ? "note" : lockedSchedule ? "locked_schedule" : "update");
      if (!update.body) return reject(update.error);
      client.checkWriteData(update);
      const { scheduleOriginalIds } = update;
      const sent = "expense_lines" in update.body ? update.body.expense_lines : undefined;
      const card = update.card + (sent ? expenseShareCard(sent, draft, Object.keys(input.imputations ?? {})) : "");
      const providerFingerprint = newProvider && hash(JSON.stringify(newProvider));
      const issued = !unconfirm && (confirming || draft.issued);
      const original = hash(JSON.stringify(draft));
      const evidence = { before: original, expected: update.fingerprint, evidence: {
        lineIds: snapshotIds(draft.expense_lines.map(({ id }) => id)),
        shares: update.imputationHashes,
        ...(scheduleOriginalIds && { paymentIds: snapshotIds(scheduleOriginalIds) }),
        ...(noteOnly ? { mode: noteMode } : unconfirm ? { mode: unconfirmMode } : {}),
        ...(update.observableChange && { observable: businessKey("observable") }),
        ...(update.foreignPurchase !== undefined && { foreign: hash(String(update.foreignPurchase)) }),
        beforeForeign: hash(String(draft.is_purchased_in_foreign_provider_country)),
        ...(update.partialFingerprints && { partial: update.partialFingerprints }),
      } };
      const action = update.action ?? saveDraftAction(update.adjustsPayment ? update.afterCents : undefined);
      const title = confirming ? t("prepareExpense.confirmThisExpense") : unconfirm ? t("prepareExpense.revertThisExpenseDraft")
        : issued ? t("prepareExpense.saveChangesConfirmedExpense") : t("prepareExpense.saveChangesExpenseDraft");
      const previous = (preview: { key: string; payload: unknown }) => preview.key === target.key &&
        hash(JSON.stringify(preview.payload)) !== hash(JSON.stringify(update.body));
      pipeline.invalidate(call, previous);
      return pipeline.preview(call, {
        ...target, payload: update.body, card, title, action, formRequired: profile.env === "production" && formRequired,
        formPrompt: t("prepareExpense.chooseConfirmationDialogSave", { action }),
        cancelled: t("prepareExpense.changesWereNotConfirmedRequest"),
        resultFields: { id, beforeCents: update.beforeCents, afterCents: update.afterCents, adjustsPayment: update.adjustsPayment },
        async run(fresh, { send }) {
          const { client, company: latest, request, result } = fresh;
          const reject = (message: string) => result(message, { status: "rejected", id }, true);
          const { body } = update;
          const surchargeWarning = "expense_lines" in body && body.expense_lines.some((line) => line.surcharge_rate !== undefined) &&
            !hasSurchargeActivity(latest.activities);
          if (surchargeWarning !== update.surchargeWarning) return reject(t("prepareExpense.companySVatSchemeChanged"));
          if (changes.provider) {
            const { provider } = await resolveProvider(changes.provider, client, request);
            if (!provider || hash(JSON.stringify(provider)) !== providerFingerprint) {
              return reject(t("prepareExpense.supplierDetailsChangedPrepareEdit"));
            }
          }
          const current = await readCurrent(client, id, request);
          const allowIssued = (issued === true && !confirming) ||
            noteOnly || unconfirm || scheduleOriginalIds !== undefined;
          const { draft, error } = parseExpenseDraft(current, id, allowIssued);
          if (!draft || hash(JSON.stringify(draft)) !== original) {
            return reject(error === protectedExpense() ? error : issued ? changedExpense() : changedDraft());
          }
          if ("epigraph" in body && body.epigraph && body.epigraph !== draft.epigraph) {
            const activity = changedDocumentActivity(latest.activities, body.date, body.epigraph, t("prepareExpense.expenseGenitive"));
            if (activity.error) return reject(activity.error);
          } else if ("date" in body && body.date !== draft.date) {
            const { error, issue } = expenseActivityIssue(latest.activities, body.date, draft.epigraph ?? undefined);
            const activityError = error ?? issue?.message;
            if (activityError) return reject(activityError);
          }
          return send(() => client.putExpense(id, body, request), {
            evidence,
            target: { ...target, reconcile: (call, entry) => reconcile(call, entry, sent) },
            rejections: { 404: missingExpense(),
              409: (error) => /bloquead|gasto (?:ya )?(?:emitido|confirmado)/iu.test(error.upstreamMessage ?? "") ? protectedExpense() : null,
              other: t("prepareExpense.tukontaRejectedEditCheckDraft") },
            ...("expense_lines" in body && { reason: (error: unknown) => expenseRejection(error, body) }),
            result(value, entry) {
              if (issued || unconfirm || noteOnly || scheduleOriginalIds) return;
              const actual = parseExpenseDraft(value, id).draft;
              if (actual && outcome(actual, entry, true) === "updated") return saved(fresh, entry, actual, false, false, sent);
            },
          });
        },
      });
    }, perform, input);
  });
}
