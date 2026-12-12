import { quotedRecordText } from "./document-language.js";
import { t, formatDecimal, formatDate } from "../i18n/index.js";
import { activityPeriodIssue, companyActivities } from "../tukonta/company.js";
import { invoiceScheduleHasExpectedSign } from "../tukonta/money.js";
import { cents, euros } from "./money.js";

type TaxRates = { vat_rate: number; retention_rate?: number; surcharge_rate?: number };
type Payment = { id?: string; date: string; amount: number; charged?: boolean; company_payment_method?: string | null };
type PaymentInput = { dueDate?: string; payments?: Payment[] };

const retentionRates = new Set([0, 0.01, 0.02, 0.07, 0.15, 0.19, 0.24]);
export const standardSurcharge: ReadonlyMap<number, number> = new Map([[0.21, 0.052], [0.10, 0.014], [0.04, 0.005]]);
const rateLabel = (rate: number) => formatDecimal(rate, "percent");

export function retentionWarnings(lines: TaxRates[], action = t("invoiceFields.whenIssuingInvoice")) {
  return lines.flatMap(({ retention_rate = 0 }, index) => retentionRates.has(retention_rate) ? [] :
    [t("invoiceFields.lineTukontaMayRejectRate", { value: index + 1, action, retention_rate: rateLabel(retention_rate) })]);
}

export function surchargeIssue(lines: TaxRates[], hasSurcharge?: boolean) {
  if (hasSurcharge !== true && lines.some(({ surcharge_rate = 0 }) => surcharge_rate > 0)) {
    return t("invoiceFields.customerDoesNotHaveRecargo");
  }
}

export function invoiceWarnings(lines: TaxRates[], hasSurcharge: boolean | undefined, footer?: string | null) {
  const warnings = retentionWarnings(lines);
  if (hasSurcharge) {
    for (const [index, line] of lines.entries()) {
      const standard = standardSurcharge.get(line.vat_rate);
      if (standard && !line.surcharge_rate) {
        warnings.push(t("invoiceFields.lineRecargoDeEquivalenciaEnabled", { value: index + 1, standard: rateLabel(standard) }));
      }
    }
  }
  if (lines.every((line) => line.vat_rate === 0) && !footer?.trim()) {
    warnings.push(t("invoiceFields.invoiceWithoutVatUsuallyNeeds"));
  }
  return warnings;
}

export function lineTaxDescription(line: TaxRates, quotas: { retentionCents: number; surchargeCents: number }) {
  return [
    ...(line.retention_rate ? [t("invoiceFields.irpfWithholding", {
      retention_rate: rateLabel(line.retention_rate),
      value: euros.format(quotas.retentionCents / 100),
    })] : []),
    ...(line.surcharge_rate ? [t("invoiceFields.surchargeWithAmount", {
      rate: rateLabel(line.surcharge_rate), value: euros.format(quotas.surchargeCents / 100),
    })] : []),
  ].map((text) => `, ${text}`).join("");
}

export function invoicePaymentSchedule({ dueDate, payments }: PaymentInput, totalCents: number) {
  if (dueDate && payments) return { error: t("invoiceFields.enterOnePaymentDateOr") };
  if (payments && (!invoiceScheduleHasExpectedSign(totalCents, payments) ||
    payments.reduce((sum, item) => sum + BigInt(cents(item.amount)), 0n) !== BigInt(totalCents))) {
    return { error: t("invoiceFields.paymentsMustAddUpInvoice", { value: euros.format(totalCents / 100) }) };
  }
  const entries = dueDate ? [{ date: dueDate, amount: totalCents / 100 }] : payments;
  return { transactions: entries?.map((payment) => ({ ...payment, charged: payment.charged ?? false })) };
}

// Only IDs present before the write are predictable. Tukonta assigns new ones.
export function invoiceScheduleKey(rows: Payment[], originalIds: string[]) {
  const known = new Set(originalIds);
  return rows.map(({ id, date, amount, charged, company_payment_method }) =>
    JSON.stringify([id && known.has(id) ? [id, company_payment_method ?? null] : null, date, cents(amount), charged])).sort();
}

export function editInvoiceSchedule(changes: PaymentInput, total: number, before?: (Payment & { id: string })[]) {
  if (!changes.payments && !changes.dueDate) return {};
  if (!before) return { error: t("invoiceCorrections.couldNotVerifyCurrentInvoice") };
  const existing = new Map(before.map((row) => [row.id, row]));
  const ids = changes.payments?.flatMap(({ id }) => id === undefined ? [] : [id]) ?? [];
  if (new Set(ids).size !== ids.length || ids.some(id => !existing.has(id))) {
    return { error: t("invoiceUpdate.invalidPaymentIds") };
  }
  const schedule = invoicePaymentSchedule(changes, total);
  if (!schedule.transactions) return { error: schedule.error };
  const expected = schedule.transactions.map((row, i) => {
    const id = changes.dueDate && before.length === 1 ? before[0].id : changes.payments?.[i].id;
    const old = id ? existing.get(id) : undefined;
    return { ...row, ...(old && { id: old.id, company_payment_method: old.company_payment_method }),
      charged: changes.payments?.[i].charged ?? old?.charged ?? false };
  });
  // An ID-less copy of the complete schedule carries no changes. In a changed
  // schedule, omitted IDs still ask Tukonta to create new rows.
  if (changes.payments && ids.length === 0) {
    const details = (rows: Payment[]) => rows.map(({ date, amount, charged }) =>
      JSON.stringify([date, cents(amount), charged ?? false])).sort();
    if (JSON.stringify(details(before)) === JSON.stringify(details(expected))) return {};
  }
  const originalIds = [...existing.keys()];
  if (JSON.stringify(invoiceScheduleKey(before, originalIds)) === JSON.stringify(invoiceScheduleKey(expected, originalIds))) return {};
  const transactions = expected.map(({ id, date, amount, charged }) => ({ ...(id && { id }), date, amount, charged }));
  const retained = new Map(expected.map(row => [row.id, row]));
  const changesPaidStatus = before.some((row) => {
    const next = retained.get(row.id);
    return (row.charged || next?.charged) &&
      (!next || row.charged !== next.charged || cents(row.amount) !== cents(next.amount) || row.date !== next.date);
  }) || expected.some((row) => row.charged && (row.id === undefined || !existing.has(row.id)));
  const warnings = before.flatMap(old => {
    if (!old.charged) return [];
    const next = retained.get(old.id);
    const payment = paymentScheduleText([old]);
    if (!next) return [t("invoiceUpdate.removePaidPayment", { payment, id: quotedRecordText(old.id) })];
    if (cents(next.amount) !== cents(old.amount)) {
      return [t("invoiceUpdate.changePaidAmount", { payment, id: quotedRecordText(old.id), amount: euros.format(next.amount) })];
    }
    return [];
  });
  return { transactions, expected, originalIds, warnings, changesPaidStatus };
}

export function paymentScheduleText(payments: Payment[]) {
  return payments.map(({ amount, date, charged }) =>
    `${euros.format(amount)} ${charged ? t("invoiceFields.received") : t("invoiceFields.due")} ${formatDate(date)}`).join(", ");
}

export function invoiceActivity(value: unknown, date: string, requested?: string, current?: string | null, validateDate = true, document = t("invoiceCorrections.invoice")) {
  const activities = companyActivities.safeParse(value).data ?? [];
  const only = activities.length === 1 ? activities[0] : undefined;
  const epigraph = requested ?? current;
  const activity = only && requested === undefined ? only :
    activities.find((item) => epigraph != null ? item.epigraph === epigraph : item.default);
  if (requested !== undefined && !activity) return { error: t("invoiceFields.activityWasNotFoundCompany", { requested: quotedRecordText(requested) }) };
  if (!activity) return {};
  if (validateDate && activityPeriodIssue(activity, date)) {
    return { error: t("invoiceFields.dateOutsideRegistrationPeriodActivity", {
      document, date: formatDate(date), epigraph: quotedRecordText(activity.epigraph),
    }) };
  }
  if (only) return { effectiveEpigraph: only.epigraph };
  return { label: `${quotedRecordText(activity.name?.trim() || t("companies.unnamed"))} (${quotedRecordText(activity.epigraph)})`, epigraph: requested, effectiveEpigraph: activity.epigraph };
}

export function changedDocumentActivity(activities: unknown, date: string, requested: string, document: string) {
  const entries = companyActivities.safeParse(activities).data;
  if (entries?.length === 1) {
    if (entries[0].epigraph !== requested) return { error: t("invoiceFields.activityWasNotFoundCompany", { requested: quotedRecordText(requested) }) };
    return { error: t("invoiceFields.companyHasOneActivityTukonta") };
  }
  return invoiceActivity(entries, date, requested, undefined, true, document);
}

export function rectificativeDateIssue(date: string, originalDate: string) {
  if (date < originalDate) return t("invoiceCorrections.rectificativaDateEarlierThanOriginal", {
    date: formatDate(date), date2: formatDate(originalDate),
  });
}
