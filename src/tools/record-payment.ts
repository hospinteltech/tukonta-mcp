import { quotedRecordText } from "../write/document-language.js";
import type { IncomeBody } from "../tukonta/client.js";
import { t, formatDocumentNumber } from "../i18n/index.js";
import { newCardRateLimit, type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, type PendingOperation } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { TukontaClient } from "../tukonta/client.js";
import { euros } from "../write/invoice-draft.js";
import {
  expensePaymentRows, matchesRecordedPayment, paymentChanged, paymentDocumentId, paymentInput,
  planPayment, readExpensePayment, readIncomePayment, readInvoicePayment, selectInvoiceForPayment,
  recordedPaymentProof, verifyPaymentProof, paymentBeforeFingerprint, type PaymentTarget, type PaymentEvent,
} from "../write/invoice-payment.js";
import { expenseShareCard, expenseWithImputations, fullExpenseBody, parseExpenseDraft, readExpenseDraft, selectExpense, unverifiedExpenseShares } from "../write/expense-update.js";
import { fullIncomeBody, incomeChanged, incomeLookup, incomeMissing, readIncome, selectIncome } from "../write/income.js";
import { readInvoiceDraft } from "../write/invoice-update.js";
import { readOnlyAnnotations, type CompanyCall } from "./context.js";
import { confirmationError, confirmedBy, writeResult } from "./write-confirmation.js";

type Plan = NonNullable<ReturnType<typeof planPayment>["plan"]> & {
  expenseBody?: Parameters<TukontaClient["putExpense"]>[1];
  incomeBody?: IncomeBody;
};
function recorded(event: PaymentEvent, { context }: CompanyCall, missingShares = "") {
  const { amountCents, remainingCents, number, operationId, confirmation, reconciledByRead } = event;
  const verified = reconciledByRead ? t("issueInvoice.verifiedReadingBack") : "";
  const label = event.kind === "expense" ? t("recordPayment.expense") : event.kind === "income" ? t("recordPayment.income") : t("recordPayment.invoice");
  const message = event.unmark
    ? t("recordPayment.unmarkedPaymentRemainingDue", {
      value: euros.format(amountCents / 100),
      label,
      number: formatDocumentNumber(quotedRecordText(number)),
      verified,
      value2: euros.format(remainingCents / 100),
    })
    : remainingCents
      ? t("recordPayment.markedPaymentRemainingDue", {
        value: euros.format(amountCents / 100),
        label,
        number: formatDocumentNumber(quotedRecordText(number)),
        verified,
        value2: euros.format(remainingCents / 100),
      })
      : t("recordPayment.paidFull", {
        value: event.kind === "expense" ? t("recordPayment.expenseLabel") : event.kind === "income" ? t("prepareDeleteDocument.income") : t("recordPayment.invoiceLabel"),
        number: formatDocumentNumber(quotedRecordText(number)),
        verified,
      });
  return writeResult(message + " " + confirmedBy(event) + missingShares, context, {
    status: "recorded", id: paymentDocumentId(event), number, operationId, confirmation, amountCents, remainingCents,
    ...(event.kind && event.kind !== "invoice" && { kind: event.kind }), ...(event.unmark && { unmark: true }),
    reconciledByRead: Boolean(reconciledByRead),
  });
}

async function reconcile(target: PaymentTarget, call: WriteCall, entry: PendingOperation, event?: PaymentEvent,
  sent?: Parameters<typeof unverifiedExpenseShares>[0]): Promise<Reconciliation> {
  if (!entry.before || !entry.expected) return { state: "unknown" };
  const id = paymentDocumentId(target);
  const read = target.kind === "expense" ? readExpenseDraft : target.kind === "income" ? readIncome : readInvoiceDraft;
  const value = await read(call.client, id, call.request);
  if (event && matchesRecordedPayment(value, event)) {
    const actual = sent && parseExpenseDraft(value, id, true).draft;
    return { state: "done", reply: recorded({ ...event, reconciledByRead: true }, call,
      sent && actual ? unverifiedExpenseShares(sent, actual) : "") };
  }
  const verified = verifyPaymentProof(value, target, entry.expected);
  if (verified) return { state: "done", reply: call.result(t("recordPayment.paymentsDocumentVerifiedReadingThem", { number: formatDocumentNumber(quotedRecordText(verified.number)) }),
    { status: "recorded", id, number: verified.number, operationId: entry.operationId,
      reconciledByRead: true, remainingCents: verified.remaining }) };
  if (paymentBeforeFingerprint(value, target) === entry.before) return { state: "not_found" };
  return { state: "unknown" };
}

export function registerRecordPayment(
  server: StaticToolServer, pipeline: OperationPipeline,
): void {
  server.addTool("prepare_payment", {
    title: "Prepare a payment update",
    description: "Mark a payment against an invoice, expense or income record. To remove the mark, set unmark and choose the payment.",
    annotations: readOnlyAnnotations,
    inputSchema: paymentInput,
  }, (input, extra) => pipeline.prepare(input.profile, extra, async (call) => {
    const { request, result, client } = call;
    client.checkWriteData(input);
    const reject = (message: string) => result(message, { status: "rejected" }, true);
    const isExpense = input.kind === "expense";
    const isIncome = input.kind === "income";
    const lookup = input.lookup;
    const incomeCriteria = isIncome && lookup ? incomeLookup.safeParse(lookup).data : undefined;
    if ((isExpense ? input.invoiceId || input.incomeId || lookup && !("expenseNumber" in lookup)
      : isIncome ? input.invoiceId || input.expenseId || input.imputations || lookup && !incomeCriteria
        : input.expenseId || input.incomeId || input.imputations)) {
      return reject(t("recordPayment.provideDetailsSelectedDocumentType"));
    }
    const selection = isExpense
      ? { kind: "expense" as const, ...await selectExpense({
        expenseId: input.expenseId, lookup: lookup && "expenseNumber" in lookup ? lookup : undefined,
      }, client, request) }
      : isIncome ? { kind: "income" as const, ...await selectIncome(input.incomeId, incomeCriteria, client, request) }
        : { kind: "invoice" as const, ...await selectInvoiceForPayment(input, client, request) };
    const changed = isExpense ? t("recordPayment.expenseOrItsPaymentSchedule")
      : isIncome ? incomeChanged() : paymentChanged();
    if (selection.candidates) {
      const choices = selection.candidates.map((item, index) => {
        const { date, total } = item;
        const number = "number" in item ? item.number : undefined;
        const description = "description" in item ? item.description : undefined;
        const label = number ? t("recordPayment.numberedDocument", {
          label: isIncome ? t("prepareDeleteDocument.income") : t("recordPayment.invoiceLabel"),
          number: formatDocumentNumber(quotedRecordText(number)),
        }) : undefined;
        const details = [label, date, euros.format(total), description && description !== number ? quotedRecordText(description) : undefined];
        return `${index + 1}. ${details.filter(Boolean).join(" · ")}`;
      }).join("\n");
      return result(t("recordPayment.severalMatchChooseCorrectOne", {
        value: isExpense ? t("recordPayment.expenses") : isIncome ? t("recordPayment.incomeRecords") : t("recordPayment.invoices"),
        choices,
      }), {
        status: "choose_document", candidates: selection.candidates,
      });
    }
    const { id } = selection;
    if (!id) return reject(selection.error ?? changed);
    const target = selection.kind === "expense" ? { kind: "expense" as const, expenseId: id }
      : selection.kind === "income" ? { kind: "income" as const, incomeId: id } : { invoiceId: id };
    const operation = {
      tool: "record_payment", key: businessKey("record_payment", selection.kind ?? "invoice", id), targetId: id,
      document: t("recordPayment.paymentScheduleDocumentId", { id: quotedRecordText(String(id)) }),
      reconcile: (fresh: WriteCall, entry: PendingOperation) => reconcile(target, fresh, entry),
    } as const;
    pipeline.invalidate(call, operation);
    const refusal = confirmationError(call.confirmation, call.profile, call.context, call.profile.env === "production");
    if (refusal) return refusal;
    const pending = await pipeline.checkPending(call, operation);
    if (pending) return pending;
    const found = selection.kind === "expense"
      ? { kind: "expense" as const, ...await readExpensePayment(client, id, request) }
      : selection.kind === "income" ? { kind: "income" as const, ...await readIncomePayment(client, id, request) }
        : { kind: "invoice" as const, ...await readInvoicePayment(client, id, request) };
    if (!found.snapshot) return reject(found.error ?? changed);
    const { snapshot } = found;
    if (selection.kind === "expense" && found.kind === "expense" && found.snapshot &&
      selection.matches && !selection.matches(found.snapshot.expense)) return reject(changed);
    if (selection.kind === "invoice" && found.kind === "invoice" && found.snapshot &&
      selection.matches && !selection.matches(found.snapshot.invoice)) return reject(changed);
    if (selection.kind === "income" && found.kind === "income" && found.snapshot &&
      selection.matches && !selection.matches(found.snapshot.income)) return reject(changed);
    const fields = "expense" in snapshot
      ? { rows: expensePaymentRows(snapshot.expense), party: snapshot.expense.provider, totalCents: snapshot.paidCents + snapshot.remainingCents }
      : "income" in snapshot ? snapshot
        : { rows: snapshot.invoice.transactions, party: snapshot.invoice.customer, totalCents: snapshot.invoice.total_amount };
    const { plan, choices, paid, error: planError } = planPayment({ ...snapshot, ...fields }, input);
    if (paid) return result(paid, { status: "already_paid", id, number: snapshot.number, remainingCents: 0 });
    if (choices) {
      const labels = choices.map(({ date, amount }, index) => `${index + 1}. ${date} · ${euros.format(amount)}`).join("\n");
      return result(`${input.unmark ? t("recordPayment.choosePaymentUnmark") : t("recordPayment.chooseWhereApplyPayment")}\n${labels}`, {
        status: "choose_transaction", id, number: snapshot.number, transactions: choices,
      });
    }
    if (!plan) return reject(planError ?? changed);
    let expenseBody: Plan["expenseBody"];
    let expenseLines: Parameters<typeof unverifiedExpenseShares>[0] | undefined;
    if ("expense" in snapshot) {
      const transactions = plan.transactions.map(({ charged, ...row }) => ({ ...row, paid: charged }));
      const { expense } = snapshot;
      if (expense.locked || expense.is_locked) {
        expenseBody = { transactions };
      } else {
        const writable = expenseWithImputations(expense, input.imputations);
        if (!writable.expense) return reject(writable.error);
        const body = fullExpenseBody(writable.expense);
        const expense_lines = body.expense_lines.map((line, index) => {
          const raw = snapshot.dua?.[index];
          return raw ? {
            ...line, customs_vat: raw.customs_vat, dua_number: raw.dua_number,
            dua_admission_date: raw.dua_admission_date, dua_supplier_expense: raw.dua_supplier_expense,
          } : line;
        });
        const fullBody = { ...body, expense_lines, transactions };
        expenseBody = fullBody;
        expenseLines = expense_lines;
        plan.card += expenseShareCard(expense_lines, expense, Object.keys(input.imputations ?? {}));
      }
    }
    if ("expense" in snapshot && snapshot.dua) {
      const numbers = snapshot.dua.flatMap(({ customs_vat, dua_number }) => customs_vat && dua_number ? [dua_number] : []);
      plan.card += t("recordPayment.duaDetailsWillBeKept", { value: numbers.length ? ` ${numbers.map((number) => formatDocumentNumber(quotedRecordText(number))).join(", ")}` : "" });
    }
    const incomeBody = "income" in snapshot ? { ...fullIncomeBody(snapshot.income), transactions: plan.transactions } : undefined;
    client.checkWriteData({ plan, expenseBody, incomeBody });
    const { amountCents, remainingCents, originalIds, expectedFingerprint } = plan;
    return pipeline.preview(call, {
      ...operation, document: t("recordPayment.paymentScheduleDocument", { number: formatDocumentNumber(quotedRecordText(snapshot.number)) }), payload: { plan, expenseBody, incomeBody },
      card: plan.card, action: plan.action, title: input.unmark ? t("recordPayment.unmarkThisPayment") : t("recordPayment.confirmPayment"),
      formPrompt: t("income.confirmActionDialog"), cancelled: t("recordPayment.paymentUpdateCanceled"),
      resultFields: { id, number: snapshot.number, amountCents, remainingCents,
        ...(input.kind && input.kind !== "invoice" && { kind: input.kind }), ...(input.unmark && { unmark: true }) },
      async run(fresh, { send, operationId }) {
        const { client, request, result } = fresh;
        const event = { ...target, ...(input.unmark && { unmark: true as const }), operationId, confirmation: fresh.confirmation,
          number: snapshot.number, amountCents, remainingCents, originalIds, expectedFingerprint,
          ...("expense" in snapshot && snapshot.duaFingerprint && { duaFingerprint: snapshot.duaFingerprint }),
        } satisfies PaymentEvent;
        const reject = (text: string) => result(text, { status: "rejected", id }, true);
        const read = event.kind === "expense" ? readExpensePayment : event.kind === "income" ? readIncomePayment : readInvoicePayment;
        const check = await read(client, id, request);
        if (!check.snapshot || check.snapshot.fingerprint !== snapshot.fingerprint) {
          return reject(event.kind === "expense" ? t("recordPayment.expensePaymentScheduleChangedPrepare")
            : event.kind === "income" ? incomeChanged() : paymentChanged());
        }
        return send(() => expenseBody ? client.putExpense(id, expenseBody, request)
          : incomeBody ? client.putIncome(id, incomeBody, request) : client.putInvoicePayments(id, plan.transactions, request), {
          evidence: { before: snapshot.fingerprint, expected: recordedPaymentProof(event) },
          target: { ...operation, reconcile: (call, entry) => reconcile(target, call, entry, event, expenseLines) },
          rejections: {
            404: event.kind === "income" ? incomeMissing() : event.kind === "expense" ? t("recordPayment.expenseNotFoundThisTukonta") : t("documents.invoiceNotFoundThisTukonta"),
            409: t("recordPayment.tukontaRejectedPaymentUpdateCheck"),
            429: newCardRateLimit(),
            other: t("recordPayment.tukontaRejectedNonInvoicePayment", { value: event.kind === "expense" ? t("prepareDeleteDocument.expense") : event.kind === "income" ? t("prepareDeleteDocument.incomeLowercase") : t("prepareDeleteDocument.invoice") }),
          },
          result: (value) => event.kind !== "expense" && matchesRecordedPayment(value, event) ? recorded(event, fresh) : undefined,
        });
      },
    });
  }, "record_payment", input));
}
