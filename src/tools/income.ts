import { quotedRecordText } from "../write/document-language.js";
import { t, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { actionInput } from "./action-input.js";
import { newCardRateLimit, type OperationPipeline, type OperationTarget, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, createdCandidate, creationSnapshot, idsInSnapshot, snapshotIds, type PendingOperation } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { TukontaClient, type RequestContext } from "../tukonta/client.js";
import {
  buildIncome, expectedIncomeFingerprint, fullIncomeBody, incomeChanged, incomeIncomplete, incomeInput,
  incomeMissing, incomeRecord, incomeScheduleFingerprint, incomeSnapshotFingerprint, incomeUpdateInput, readIncome,
  searchIncomes, selectIncome, type Income,
} from "../write/income.js";
import { euros, resolveInvoiceCustomer } from "../write/invoice-draft.js";
import { readOnlyAnnotations } from "./context.js";
import { confirmedBy } from "./write-confirmation.js";

type Input = z.output<typeof incomeInput> | z.output<typeof incomeUpdateInput>;
type Candidate = NonNullable<Awaited<ReturnType<typeof searchIncomes>>>[number];

function candidatesText(candidates: Candidate[]) {
  return candidates.map(({ id, number, date, total }) =>
    t("income.datedId", { number: formatDocumentNumber(quotedRecordText(number)), date: formatDate(date), value: euros.format(total), id: quotedRecordText(id) })).join("\n");
}

type CheckPending = (target: OperationTarget) => Promise<ReturnType<WriteCall["result"]> | undefined>;

async function prepare(input: Input, client: TukontaClient, request: RequestContext, activities: unknown, check?: CheckPending) {
  let previous: Income | undefined;
  if ("changes" in input) {
    const selection = await selectIncome(input.incomeId, input.lookup, client, request);
    if (selection.candidates) return { choices: selection.candidates };
    if (!selection.id) return { error: selection.error };
    const pending = await check?.(updateTarget(selection.id));
    if (pending) return { pending };
    const value = await readIncome(client, selection.id, request);
    if (value === undefined) return { error: incomeMissing() };
    previous = incomeRecord.safeParse(value).data;
    if (!previous || previous.id !== selection.id) return { error: incomeIncomplete() };
    if (selection.matches && !selection.matches(previous)) return { error: incomeChanged() };
  }
  const fields = "changes" in input ? input.changes : input;
  const customerInput = "changes" in input ? input.changes.customer ?? { customerId: previous?.customer.id } : input;
  const { customer, error } = await resolveInvoiceCustomer(customerInput, client, request);
  if (!customer) return { error };
  const draft = buildIncome(fields, customer, activities, previous);
  if (!draft.body) return { error: draft.error };
  const { body, totalCents, card, action, effectiveEpigraph } = draft;
  const lookup = { customerId: body.customer, documentNumber: body.document_number };
  const pending = await check?.(createTarget(lookup));
  if (pending) return { pending };
  let candidates: Candidate[] = [];
  if (!previous || body.customer !== previous.customer.id || body.document_number !== previous.document_number) {
    const matches = await searchIncomes(client, lookup, request);
    if (!matches) return { error: t("income.couldNotCompleteSearchMatching") };
    candidates = matches.filter(({ id }) => id !== previous?.id);
    if (candidates.length && !("allowDuplicate" in input && input.allowDuplicate)) return { duplicates: candidates };
  }
  const expectedPayments = body.transactions ?? previous?.transactions ??
    [{ date: body.date, amount: totalCents / 100, charged: false }];
  const originalLineIds = previous?.invoice_lines.map(({ id }) => id) ?? [];
  const originalPaymentIds = previous?.transactions.map(({ id }) => id) ?? [];
  const fingerprint = expectedIncomeFingerprint({ ...body, epigraph: effectiveEpigraph }, totalCents / 100);
  const scheduleFingerprint = incomeScheduleFingerprint(expectedPayments);
  if (previous && fingerprint === expectedIncomeFingerprint(fullIncomeBody(previous), previous.total_amount) &&
    scheduleFingerprint === incomeScheduleFingerprint(previous.transactions)) return { error: t("income.specifyWhatChangeIncomeRecord") };
  const retainedMethods = previous?.transactions.filter(({ id }) => expectedPayments.some((row) => row.id === id))
    .map(({ id, company_payment_method }) => businessKey("payment_method", id, company_payment_method ?? null)).sort();
  const originalFingerprint = previous && incomeSnapshotFingerprint(previous);
  const previewCard = candidates.length
    ? t("income.thisCustomerAlreadyHasIncome", { card, candidates: candidatesText(candidates) })
    : card;
  return { preview: {
    body, card: previewCard, action, customerId: lookup.customerId, number: lookup.documentNumber, fingerprint,
    originalFingerprint, totalCents, scheduleFingerprint, originalLineIds, originalPaymentIds, retainedMethods,
    formRequired: !!body.transactions &&
      (previous?.transactions.some(({ charged }) => charged) === true || body.transactions.some(({ charged }) => charged)),
    incomeId: previous?.id, matches: candidates.map(({ id }) => id).sort(),
  } };
}


function matchesIncome(income: Income, entry: PendingOperation) {
  if (!entry.expected || typeof entry.evidence?.schedule !== "string") return false;
  if (!Array.isArray(entry.evidence.lineIds) || !Array.isArray(entry.evidence.paymentIds)) return false;
  const lineIds = idsInSnapshot(income.invoice_lines.map(({ id }) => id), entry.evidence.lineIds);
  const paymentIds = idsInSnapshot(income.transactions.map(({ id }) => id), entry.evidence.paymentIds);
  const methods = entry.evidence.paymentMethods;
  if (Array.isArray(methods)) {
    const actual = new Set(income.transactions.map(({ id, company_payment_method }) =>
      businessKey("payment_method", id, company_payment_method ?? null)));
    if (!methods.every((method) => actual.has(method))) return false;
  }
  return expectedIncomeFingerprint(fullIncomeBody(income), income.total_amount, lineIds) === entry.expected &&
    incomeScheduleFingerprint(income.transactions, paymentIds) === entry.evidence.schedule;
}

function saved(income: Income, entry: PendingOperation, call: WriteCall, reconciledByRead = false) {
  const created = entry.tool === "create_income";
  const verified = reconciledByRead ? t("income.verifiedReadingBack") : "";
  return call.result(t("income.income", {
    document_number: formatDocumentNumber(quotedRecordText(income.document_number)),
    value: created ? t("income.recorded") : t("income.updated"),
    verified,
    call: confirmedBy(call),
  }), {
    status: created ? "created" : "updated", id: income.id, operationId: entry.operationId, reconciledByRead,
  });
}

async function reconcile(call: WriteCall, entry: PendingOperation, id: string): Promise<Reconciliation> {
  const { data: income } = incomeRecord.safeParse(await readIncome(call.client, id, call.request));
  if (income?.id !== id) return { state: "unknown" };
  if (matchesIncome(income, entry)) return { state: "done", reply: saved(income, entry, call, true) };
  return { state: incomeSnapshotFingerprint(income) === entry.before ? "not_found" : "unknown" };
}

function updateTarget(id: string): OperationTarget {
  return { tool: "update_income", key: businessKey("update_income", id), targetId: id, document: t("income.incomeId", { id: quotedRecordText(String(id)) }),
    reconcile: (call, entry) => reconcile(call, entry, id) };
}

function createTarget(lookup: { customerId: string; documentNumber: string }): OperationTarget {
  return {
    tool: "create_income", key: businessKey("create_income", lookup.customerId, lookup.documentNumber), document: t("income.numberedIncome", { documentNumber: formatDocumentNumber(quotedRecordText(lookup.documentNumber)) }),
    async reconcile(call, entry) {
      const matches = await searchIncomes(call.client, lookup, call.request);
      if (!matches) return { state: "unknown" };
      const found = createdCandidate(entry, matches, ({ id }) => id);
      return found.state === "done" ? reconcile(call, entry, found.item.id) : { state: found.state };
    },
  };
}

export function registerIncomeTools(
  server: StaticToolServer, pipeline: OperationPipeline,
) {
  server.addTool("prepare_income", {
    title: "Prepare an income record",
    description: "Record income from an external document or edit an income record. For locked records, edit the payment schedule.",
    annotations: readOnlyAnnotations,
    inputSchema: z.discriminatedUnion("action", [
      actionInput(incomeInput.extend({ action: z.literal("create") })),
      actionInput(incomeUpdateInput.extend({ action: z.literal("update") })),
    ]),
  }, (input, extra) => pipeline.prepare(input.profile, extra, async (call) => {
    const { request, company, result, client } = call;
    client.checkWriteData(input);
    const planned = await prepare(input, client, request, company.activities, (target) => {
      if (target.tool === "update_income") pipeline.invalidate(call, (other) => other.targetId === target.targetId && other.key === target.key);
      return pipeline.checkPending(call, target);
    });
    if (planned.pending) return planned.pending;
    if (planned.choices) return result(t("income.severalIncomeRecordsMatchChoose", { choices: candidatesText(planned.choices) }),
      { status: "choose_document", candidates: planned.choices });
    if (planned.duplicates) return result(t("income.customerAlreadyHasIncomeThis", { duplicates: candidatesText(planned.duplicates) }) +
      t("income.ifYouStillWantSubmit"),
      { status: "duplicate", candidates: planned.duplicates }, true);
    const { preview } = planned;
    if (!preview) return result(planned.error ?? incomeIncomplete(), { status: "rejected" }, true);
    client.checkWriteData(preview);
    const creation = createTarget({ customerId: preview.customerId, documentNumber: preview.number });
    const target = preview.incomeId ? updateTarget(preview.incomeId) : creation;
    return pipeline.preview(call, {
      ...target, formRequired: call.profile.env === "production" && preview.formRequired, card: preview.card, action: preview.action, payload: preview.body, title: t("income.confirmIncomeRecord"),
      formPrompt: t("income.confirmActionDialog"), cancelled: t("income.incomeRecordingCanceledPrepareNew"),
      resultFields: { id: preview.incomeId },
      async run(fresh, { send, changes }) {
        const { client, request, company, result } = fresh;
        if (preview.incomeId) {
          const pending = await pipeline.checkPending(fresh, creation, changes);
          if (pending) return pending;
        }
        const current = await prepare(input, client, request, company.activities);
        if (!current.preview || JSON.stringify(current.preview) !== JSON.stringify(preview)) {
          return result(incomeChanged(), { status: "rejected" }, true);
        }
        const id = preview.incomeId;
        return send(() => id ? client.putIncome(id, preview.body, request) : client.postIncome(preview.body, request), {
          evidence: {
            before: id ? preview.originalFingerprint : creationSnapshot(preview.matches), expected: preview.fingerprint,
            evidence: { schedule: preview.scheduleFingerprint, lineIds: snapshotIds(preview.originalLineIds),
              paymentIds: snapshotIds(preview.originalPaymentIds),
              ...(preview.retainedMethods && { paymentMethods: preview.retainedMethods }) },
          },
          rejections: {
            ...(id && { 404: incomeMissing() }),
            409: (error) => !id && preview.matches.length ? t("income.tukontaRejectedDuplicateNumber409") : t("income.tukontaRejectedIncomeRecord", { status: error.status }),
            429: newCardRateLimit(),
            other: (error) => t("income.tukontaRejectedIncomeRecord", { status: error.status }),
          },
          result(value, entry) {
            const { data: income } = incomeRecord.safeParse(value);
            if (income && (!id || income.id === id) && matchesIncome(income, entry)) return saved(income, entry, fresh);
          },
        });
      },
    });
  }, input.action === "update" ? "update_income" : "create_income", input));
}
